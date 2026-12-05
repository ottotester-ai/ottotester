/**
 * `domain/prompts/` — owns the Prompt + PromptVersion entities
 * end-to-end.
 *
 * Public surface:
 *
 *   • `promptRepository` — the only module in the codebase that imports
 *     the `Prompt` / `PromptVersion` Mongoose models directly. Callers
 *     should `import * as promptRepo from '@server/domain/prompts/promptRepository.js'`
 *     (mirrors `orgSettingsRepository.js` / `variantRepository.js`
 *     conventions) so `vi.mock` can intercept on the exact module
 *     path. Both reads (`getActive`, `findByName`, `listVersions`)
 *     and writes (`create`, `createVersion`, `publishVersion`) live
 *     here.
 *
 *   • `registerPromptDefault(name, body)` — call from each agent at
 *     module load to register the code-bundled fallback that
 *     `getActive` returns when Mongo is unreachable or the prompt
 *     row hasn't been seeded yet. The fallback IS the agent's
 *     historical compiled-in body — moving prompts to the store is
 *     a demotion to "runtime source of truth," not a removal from
 *     code.
 *
 * Layering rule: nothing else imports `Prompt` / `PromptVersion`
 * from `db/models/`. If you need a new query / write shape, add it
 * to the repo first.
 */

export type { PromptType, IPrompt, IPromptComment } from '@server/db/models/Prompt.js'
export { PROMPT_TYPES } from '@server/db/models/Prompt.js'
export type { IPromptVersion } from '@server/db/models/PromptVersion.js'
