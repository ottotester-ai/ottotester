/**
 * A stand-in for `registerPromptDefault` that keeps every registration, for
 * tests that check the default body a prompt module registers.
 *
 * Each prompt module registers its code-bundled default once, while it
 * loads. A test cannot read that call from the mock's own `mock.calls`:
 * vitest clears every mock's calls before each test, so a call made at load
 * is gone by the time a test runs. This recorder keeps the calls in its own
 * list, which nothing clears.
 *
 * Load it inside `vi.hoisted` with a dynamic import, so the recorder exists
 * before `vi.mock` hands it to the module under test:
 *
 *   const hoisted = await vi.hoisted(async () => {
 *     const { promptRegistrationRecorder } = await import('@server/domain/prompts/__tests__/_promptRegistrations.js')
 *     return { getActive: vi.fn(), ...promptRegistrationRecorder() }
 *   })
 *
 * Each suite makes its own, so one file's registrations never reach another.
 *
 * The leading `_` and the missing `.test.ts` suffix keep vitest from running
 * it as a test file. It lives beside the repository it stands in for.
 */
import { vi } from 'vitest'

export function promptRegistrationRecorder() {
  /** Every `registerPromptDefault` call, in order: `[name, type, body, options]`. */
  const registered: unknown[][] = []
  return {
    registered,
    registerPromptDefault: vi.fn((...args: unknown[]) => {
      registered.push(args)
    }),
    /** The default body registered under `name`. Throws when nothing was
     * registered under it, so a dropped registration fails loudly. */
    bodyOf(name: string): string {
      const call = registered.find((c) => c[0] === name)
      if (!call) throw new Error(`${name} was not registered`)
      return call[2] as string
    },
  }
}
