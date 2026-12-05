/**
 * Settings the supplier SDKs read when they load, made safe before they do.
 *
 * `@ai-sdk/openai` and `@ai-sdk/anthropic` each build a default client the
 * moment the package loads, and that client reads its base address from
 * `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL`. From AI SDK 7 a blank address
 * throws ("baseURL must be a non-empty string") instead of being ignored,
 * so a server whose environment carries `OPENAI_BASE_URL=` would not start.
 * An empty value is easy to get: a compose file's `${OPENAI_BASE_URL:-}`, or
 * a self-hoster's `.env` with the line left blank.
 *
 * A blank value means "not set" everywhere this codebase reads these names
 * (see `supplierSettings.ts`), so removing it changes nothing but the crash.
 * Only the names an SDK reads at load are touched; our own clients are
 * always given an address explicitly.
 *
 * Imported first by `modelClients.ts`, the one module that imports the
 * supplier SDKs, so it runs before they load. Kept in its own module
 * because an ES module's imports all run before its own code.
 */

/** The base-address settings a supplier SDK reads when it loads. */
export const SDK_BASE_URL_SETTINGS = ['OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL'] as const

/** Remove each setting in {@link SDK_BASE_URL_SETTINGS} whose value is blank
 * or only spaces. Exported for tests. */
export function dropBlankSdkBaseUrls(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of SDK_BASE_URL_SETTINGS) {
    if (env[name] !== undefined && env[name]!.trim() === '') delete env[name]
  }
}

dropBlankSdkBaseUrls()
