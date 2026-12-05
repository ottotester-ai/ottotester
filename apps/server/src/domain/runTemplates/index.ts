/**
 * `domain/runTemplates/` — owns the unified RunTemplate entity.
 *
 * Replaces `domain/replayTemplates/` (the old `ReplayTemplate`-only
 * module) and the embedded `Application.templates[] IRunTemplate`
 * sub-schema, consolidating three flavors of run configuration
 * (replay, generation, resume) into a single discriminator-based
 * Mongoose model.
 *
 * Public surface:
 *
 *   • `runTemplateRepository` — the centralized access point.
 *     Callers should:
 *
 *       import * as runTemplateRepo
 *         from '@server/domain/runTemplates/runTemplateRepository.js'
 *
 *     The `vi.mock` pattern in tests targets the exact module path
 *     (same convention as `replayTemplates/` and `applications/`).
 *
 * Layering rule: `domain/` only. No `application/` or `infrastructure/`
 * imports inside this module. Cascade hooks called from `routes/` or
 * `application/` layer are defined here (pure domain data operations)
 * and invoked from the caller's layer.
 *
 * One documented exception: `db/scoped.ts` imports `RunTemplate`
 * directly via a relative path for the workspace cascade registry —
 * that is internal `db/` plumbing and is not a domain consumer in the
 * layered-architecture sense.
 */

export type {
  IRunTemplate,
  IReplayRunTemplate,
  IGenerationRunTemplate,
  IResumeRunTemplate,
  AnyRunTemplate,
  RunTemplateKind,
} from './runTemplateRepository.js'
