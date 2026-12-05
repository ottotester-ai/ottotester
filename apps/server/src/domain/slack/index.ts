/**
 * Umbrella barrel for the `slack/` domain group.
 *
 * Re-exports each Slack sub-module's public surface under a namespace
 * so call sites can write
 *   `import { installs, channels, routingRules, outbox, threadCursors }
 *      from '@server/domain/slack/index.js'`
 * and reach the sub-module functions as `installs.findOneByIdInWorkspace`,
 * `channels.findOneByIdInWorkspace`, etc.
 *
 * Sub-modules share function names (`findOneByIdInWorkspace`,
 * `listByWorkspace`, `deleteOneByIdInWorkspace`), so flat
 * `export *` would collide — namespace re-exports keep each
 * sub-module's surface intact. Existing call sites continue to import
 * from each sub-module's own barrel; the umbrella is opt-in.
 *
 * Established by the folder-consolidation refactor (the "shocked at
 * the sprawl" sweep that collapsed five top-level `slack*` siblings
 * into this umbrella).
 */

export * as installs from './installs/index.js'
export * as channels from './channels/index.js'
export * as routingRules from './routingRules/index.js'
export * as outbox from './outbox/index.js'
export * as threadCursors from './threadCursors/index.js'
