/**
 * GET /api/public-settings — public, unauthenticated.
 *
 * The few facts about this installation that a screen needs before anyone
 * is signed in:
 *
 * - The terms and privacy pages signup asks people to agree to, each
 *   present only when the installation set it.
 * - Whether this installation can send email, and who it comes from.
 *   Signup, forgot password and invitations change when it cannot, and
 *   signup names the sender so a person knows which address to look for.
 * - `firstAccount`, only while the install has no accounts at all. A
 *   signed-out visitor then opens on Create account instead of Sign in,
 *   and its note says the account is for OttoTester itself, separate from
 *   the AI company the installer set up (`supplierName`), and whether it
 *   becomes the admin (`becomesAdmin`). The installer reads the same field
 *   for its last lines, so the two always name the same company.
 * - `signInProviders`, the Google, GitHub and Microsoft sign-ins this
 *   server turned on, from the same list the sign-in setup uses. Sign in
 *   and Create account show a button for each and no others. Empty on an
 *   installed copy, which never turns any on.
 *
 * **Why it is public.** Signup runs before there is a session, and it has
 * to know whether to show the agreement box at all.
 *
 * **What it discloses.** Only what the signed-out screens would show
 * anyway: the addresses of pages the installation chose to publish, and
 * the sender address every email from it already carries. `firstAccount`
 * also tells anyone who can reach a new install that it has no accounts
 * yet, and which AI company it uses. Neither lets them do anything they
 * could not already do by signing up as its admin, and both are gone once
 * an account exists. `signInProviders` names only the buttons the sign-in
 * page shows anyone. Nothing else goes in here without the same test,
 * because every field is readable by anyone who can reach the server.
 *
 * One route for these facts rather than one per question, so a signed-out
 * screen makes one request. The two other public routes answer different
 * questions (`/api/build-info` is the running build, `/api/sso` is a
 * per-address lookup).
 */
import { Router } from 'express'

import { legalDocumentUrls } from '@server/domain/users/legalDocuments.js'
import { enabledSocialProviders } from '@server/infrastructure/auth/socialProviders.js'
import { parseInitialSuperadminsEnv } from '@server/infrastructure/auth/superadminBootstrap.js'
import { hasAnyAccount } from '@server/infrastructure/auth/userRepository.js'
import { canSend, resolveSender } from '@server/infrastructure/email/transport.js'
import { supplierDisplayName } from '@server/infrastructure/llm/modelClients.js'
import { parseModelSpec } from '@server/infrastructure/llm/modelSpec.js'
import { DEFAULT_MODEL_NAMES, readSetting } from '@server/infrastructure/llm/supplierSettings.js'

const router = Router()

router.get('/', async (_req, res) => {
  const sender = resolveSender()
  res.json({
    ...legalDocumentUrls(),
    email: {
      enabled: canSend(),
      ...(sender ? { sender: { name: sender.displayName, address: sender.email } } : {}),
    },
    signInProviders: enabledSocialProviders(),
    ...(await firstAccount()),
  })
})

interface FirstAccount {
  /** The first account becomes the global admin: nobody is named in
   * `INITIAL_SUPERADMINS`, so the earliest account is (see
   * `superadminBootstrap.ts`). */
  becomesAdmin: boolean
  /** The company the install's default model comes from, as the app names
   * it everywhere else. Left out when the default model is unset or not
   * one the app knows. */
  supplierName?: string
}

/** `{ firstAccount }` while the install has no accounts, otherwise nothing.
 * A failed read leaves it out too: the screens then behave as they did
 * before this field existed, which never strands anyone. */
async function firstAccount(): Promise<{ firstAccount?: FirstAccount }> {
  try {
    if (await hasAnyAccount()) return {}
  } catch (err) {
    console.warn('[public-settings] could not tell whether any account exists:', err)
    return {}
  }
  const supplierName = defaultSupplierName()
  return {
    firstAccount: {
      becomesAdmin: parseInitialSuperadminsEnv(process.env.INITIAL_SUPERADMINS).length === 0,
      ...(supplierName ? { supplierName } : {}),
    },
  }
}

function defaultSupplierName(): string | undefined {
  const spec = readSetting(DEFAULT_MODEL_NAMES)
  if (!spec) return undefined
  try {
    return supplierDisplayName(parseModelSpec(spec).provider)
  } catch {
    return undefined
  }
}

export default router
