/**
 * Shared abstractions used across multiple agents.
 *
 * Today: reasoning-first output discipline (zod schema fragment +
 * system-prompt directive). The analyzer beachhead is the first
 * consumer; planner/generator/healer/scanner roll out one PR at a time,
 * each importing from this module.
 *
 * Add a new shared agent abstraction only when at least two agents need
 * it identically — anything one-agent specific belongs in that agent's
 * own module, not here. Sprawl in shared modules is corrosive.
 */
export {
  REASONING_MAX_CHARS,
  REASONING_FIELD_DESCRIPTION,
  reasoningField,
} from './reasoningField.js'
export { reasoningFirstDirective } from './reasoningFirstDirective.js'
