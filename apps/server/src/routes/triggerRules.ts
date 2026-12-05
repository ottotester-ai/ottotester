/**
 * `/api/workspaces/:workspaceId/trigger-rules` — CRUD for TriggerRule
 * documents.
 *
 * Provider-agnostic at the route level: the discriminator `provider`
 * field on the body selects the correct Mongoose sub-schema and
 * validates the provider-specific event-vocabulary fields. Today only
 * `provider: 'github'` is accepted; future providers land as additive
 * entries in `triggerRuleRepository.create` and the validation block
 * below — no changes to this file's structure required.
 *
 * Event vocabulary:
 *   v1 carried `eventType: 'push' | 'pull_request'`. Both retired —
 *   `deployment_status` is the sole supported event. See the
 *   TriggerRule schema header for the seam-preservation rationale.
 *   Branch glob filtering and PR sub-events both retired too:
 *   environment label differentiates Preview from Production for the
 *   canonical PaaS workflow.
 *
 * Mounted at `/api/workspaces/:workspaceId/trigger-rules` in `index.ts`
 * behind `requireWorkspaceMember`. Permission: `ciIntegrations.write`
 * for create/update/delete, `ciIntegrations.read` for list/get.
 *
 * Query filters:
 *   GET ?provider=github&repoIdentifier=owner/repo  → repo-centric view
 *   GET ?templateId=<id>                            → template-centric view
 *
 * Architecture note (ADR 0018): route lives at the top-level workspace
 * path rather than under `/github/` because TriggerRule is provider-
 * agnostic at its core — the discriminator selects the provider. A
 * GitLab future slice will use the same GET ?provider=gitlab endpoints.
 */

import { Router, type Request, type Response } from 'express'
import { requireWorkspacePermission } from '@server/infrastructure/auth/middleware.js'
import * as triggerRuleRepo from '@server/domain/triggerRules/triggerRuleRepository.js'
import * as runTemplateRepo from '@server/domain/runTemplates/runTemplateRepository.js'
import { findReferenceProblem } from '@server/application/access/workspaceReferences.js'
import type {
  TriggerRuleProvider,
  GitHubEventType,
} from '@server/domain/triggerRules/triggerRuleRepository.js'

const router = Router({ mergeParams: true })

// ── Helpers ────────────────────────────────────────────────────────────────

/** Lean serialization — remap `_id → id` so frontend types work.
 * Returns a plain object safe to JSON-serialize.
 *
 * The double-cast (`as unknown as`) is deliberate: `AnyTriggerRule` is a
 * typed Mongoose lean result whose interface doesn't carry an index
 * signature. We need a plain spread-able record here, and the lean()
 * result IS a plain object at runtime — the cast is safe. */
function toView(doc: triggerRuleRepo.AnyTriggerRule): Record<string, unknown> {
  const obj = doc as unknown as Record<string, unknown>
  return {
    ...obj,
    id: obj._id,
  }
}

/** True when `templateId` names a template this workspace's CI rules
 * are allowed to use — one in the CI pool.
 *
 * A rule pointing at a manual template is what let an edit made before a
 * manual run change what the next commit's CI run did. Offering only CI
 * templates in the picker is presentation; this check is what holds when
 * an id is pasted, replayed from an old client, or guessed. Absent ids
 * pass — an update that doesn't touch the template isn't ours to reject
 * (create already requires one via `validateCreateBody`). */
async function templateIsUsableByCiRules(
  templateId: unknown,
  workspaceId: string,
): Promise<boolean> {
  if (templateId === undefined) return true
  if (typeof templateId !== 'string' || !templateId) return false
  const template = await runTemplateRepo.findOneByIdInWorkspaceForPool(
    templateId,
    workspaceId,
    'ci',
  )
  return Boolean(template)
}

/** One message for both write paths. Plain language: the operator picked
 * a row in a list, so what helps is naming the list it has to come from. */
const NOT_A_CI_TEMPLATE =
  'Pick a run setting from this connection\'s list. This one belongs somewhere else.'

const VALID_GITHUB_EVENT_TYPES: GitHubEventType[] = ['deployment_status']
const VALID_PROVIDERS: TriggerRuleProvider[] = ['github', 'gitlab', 'azureDevOps', 'bitbucket']

/** Validate the write body for a create payload. Returns either a
 * cleaned input or a 400-shaped error string. */
function validateCreateBody(
  body: unknown,
): { ok: true; input: triggerRuleRepo.CreateTriggerRuleInput } | { ok: false; error: string } {
  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'request body must be a JSON object' }
  }
  const b = body as Record<string, unknown>

  // provider
  if (typeof b.provider !== 'string' || !(VALID_PROVIDERS as string[]).includes(b.provider)) {
    return { ok: false, error: `provider must be one of: ${VALID_PROVIDERS.join(', ')}` }
  }
  const provider = b.provider as TriggerRuleProvider

  // Only GitHub is fully implemented in v1. Future providers: remove
  // this guard and add their validation branches below.
  if (provider !== 'github') {
    return {
      ok: false,
      error: `provider '${provider}' is not yet supported. Only 'github' trigger rules can be created in v1.`,
    }
  }

  // Common base fields
  if (typeof b.integrationId !== 'string' || !b.integrationId) {
    return { ok: false, error: 'integrationId is required' }
  }
  if (typeof b.repoIdentifier !== 'string' || !b.repoIdentifier) {
    return { ok: false, error: 'repoIdentifier is required' }
  }
  if (typeof b.templateId !== 'string' || !b.templateId) {
    return { ok: false, error: 'templateId is required' }
  }

  // Optional environment filter — empty string treated as "match any"
  // (same as absent). Trim before storing so accidental whitespace
  // doesn't mis-equate at match time.
  let environment: string | undefined
  if (b.environment !== undefined && b.environment !== null && b.environment !== '') {
    if (typeof b.environment !== 'string') {
      return { ok: false, error: 'environment must be a string' }
    }
    const trimmed = b.environment.trim()
    if (trimmed) environment = trimmed
  }

  // GitHub-specific fields — only `eventType: 'deployment_status'`
  // is accepted (the sole supported event type).
  if (
    typeof b.eventType !== 'string' ||
    !(VALID_GITHUB_EVENT_TYPES as string[]).includes(b.eventType)
  ) {
    return {
      ok: false,
      error: `eventType must be one of: ${VALID_GITHUB_EVENT_TYPES.join(', ')}`,
    }
  }
  const eventType = b.eventType as GitHubEventType

  return {
    ok: true,
    input: {
      provider: 'github',
      workspaceId: '', // filled by route handler from req.workspaceId
      integrationId: b.integrationId,
      repoIdentifier: b.repoIdentifier,
      templateId: b.templateId,
      ...(environment !== undefined ? { environment } : {}),
      eventType,
      ...(typeof b.isDefault === 'boolean' ? { isDefault: b.isDefault } : {}),
    },
  }
}

/** Validate a partial update body. Returns the patch or a 400-error.
 * `provider` is immutable (discriminator); `workspaceId` / `integrationId`
 * are not patchable by the UI. */
function validateUpdateBody(
  body: unknown,
): { ok: true; patch: Record<string, unknown> } | { ok: false; error: string } {
  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'request body must be a JSON object' }
  }
  const b = body as Record<string, unknown>

  if (b.provider !== undefined) {
    return { ok: false, error: 'provider is immutable — delete and recreate to change provider' }
  }
  if (b.workspaceId !== undefined || b.integrationId !== undefined) {
    return { ok: false, error: 'workspaceId and integrationId are not patchable' }
  }

  const patch: Record<string, unknown> = {}

  if (b.repoIdentifier !== undefined) {
    if (typeof b.repoIdentifier !== 'string' || !b.repoIdentifier) {
      return { ok: false, error: 'repoIdentifier must be a non-empty string' }
    }
    patch.repoIdentifier = b.repoIdentifier
  }

  if (b.templateId !== undefined) {
    if (typeof b.templateId !== 'string' || !b.templateId) {
      return { ok: false, error: 'templateId must be a non-empty string' }
    }
    patch.templateId = b.templateId
  }

  if (b.environment !== undefined) {
    // Allow null / empty string to clear the filter ("match any environment").
    // We pass `null` (not `undefined`) so Mongoose actually stores the
    // cleared value via findOneAndUpdate. Setting `undefined` is a no-op
    // in BSON — the field would remain unchanged in Mongo.
    // `matchesEnvironmentFilter` treats falsy values as "match any", so
    // `null` is the correct cleared sentinel.
    if (b.environment === null || b.environment === '') {
      patch.environment = null
    } else if (typeof b.environment === 'string') {
      const trimmed = b.environment.trim()
      patch.environment = trimmed ? trimmed : null
    } else {
      return { ok: false, error: 'environment must be a string or null' }
    }
  }

  if (b.eventType !== undefined) {
    if (!(VALID_GITHUB_EVENT_TYPES as string[]).includes(String(b.eventType))) {
      return {
        ok: false,
        error: `eventType must be one of: ${VALID_GITHUB_EVENT_TYPES.join(', ')}`,
      }
    }
    patch.eventType = b.eventType
  }

  return { ok: true, patch }
}

// ── Routes ─────────────────────────────────────────────────────────────────

/**
 * GET /trigger-rules
 * List trigger rules for the workspace with optional filters.
 *   ?provider=github&repoIdentifier=acme/checkout  → repo-centric view
 *   ?templateId=<id>                               → template-centric view
 *
 * Both views return rules from the same collection; the two surfaces
 * on the frontend are "inverted queries" of the same data (ADR 0018).
 */
router.get('/', requireWorkspacePermission('ciIntegrations.read'), async (req: Request, res: Response) => {
  try {
    const { provider, repoIdentifier, templateId } = req.query

    const rules = await triggerRuleRepo.listForWorkspace(req.workspaceId!, {
      ...(provider && typeof provider === 'string' ? { provider: provider as TriggerRuleProvider } : {}),
      ...(repoIdentifier && typeof repoIdentifier === 'string' ? { repoIdentifier } : {}),
      ...(templateId && typeof templateId === 'string' ? { templateId } : {}),
    })

    res.json(rules.map(toView))
  } catch (err) {
    console.error('[trigger-rules] list failed:', err)
    res.status(500).json({ error: 'failed to list trigger rules' })
  }
})

/**
 * GET /trigger-rules/:id
 * Fetch a single trigger rule by id (scoped to workspace).
 */
router.get('/:id', requireWorkspacePermission('ciIntegrations.read'), async (req: Request, res: Response) => {
  try {
    const rule = await triggerRuleRepo.findById(String(req.params.id))
    if (!rule || rule.workspaceId !== req.workspaceId) {
      return res.status(404).json({ error: 'trigger rule not found' })
    }
    res.json(toView(rule))
  } catch (err) {
    console.error('[trigger-rules] get failed:', err)
    res.status(500).json({ error: 'failed to fetch trigger rule' })
  }
})

/**
 * POST /trigger-rules
 * Create a new trigger rule.
 *
 * v1 only accepts `provider: 'github'`. Future providers: add their
 * validation branches to `validateCreateBody` + an entry to
 * `triggerRuleRepo.create`. This file itself needs no structural change.
 */
router.post('/', requireWorkspacePermission('ciIntegrations.write'), async (req: Request, res: Response) => {
  try {
    const validated = validateCreateBody(req.body)
    if (!validated.ok) return res.status(400).json({ error: validated.error })
    if (!(await templateIsUsableByCiRules(validated.input.templateId, req.workspaceId!))) {
      return res.status(400).json({ error: NOT_A_CI_TEMPLATE })
    }
    // The CI connection must be this workspace's too. A rule naming another
    // workspace's connection never fires, but the other workspace deleting
    // that connection deletes the rule with it.
    const problem = await findReferenceProblem(req.workspaceId!, {
      ciIntegrationId: validated.input.integrationId,
    })
    if (problem) return res.status(problem.status).json({ error: problem.error })

    // Inject the workspace id from the session, not the body.
    const input = { ...validated.input, workspaceId: req.workspaceId! }

    const rule = await triggerRuleRepo.create(input)
    res.status(201).json(toView(rule))
  } catch (err) {
    console.error('[trigger-rules] create failed:', err)
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: `failed to create trigger rule: ${msg}` })
  }
})

/**
 * PUT /trigger-rules/:id
 * Partial update. `provider` and `workspaceId` are immutable.
 */
router.put('/:id', requireWorkspacePermission('ciIntegrations.write'), async (req: Request, res: Response) => {
  try {
    const validated = validateUpdateBody(req.body)
    if (!validated.ok) return res.status(400).json({ error: validated.error })
    if (!(await templateIsUsableByCiRules(validated.patch.templateId, req.workspaceId!))) {
      return res.status(400).json({ error: NOT_A_CI_TEMPLATE })
    }

    const rule = await triggerRuleRepo.update(
      String(req.params.id),
      req.workspaceId!,
      validated.patch,
    )
    if (!rule) return res.status(404).json({ error: 'trigger rule not found' })
    res.json(toView(rule))
  } catch (err) {
    console.error('[trigger-rules] update failed:', err)
    res.status(500).json({ error: 'failed to update trigger rule' })
  }
})

/**
 * DELETE /trigger-rules/:id
 * Hard-delete a trigger rule (no soft-delete — the rule is an
 * operator config binding, not user content).
 */
router.delete('/:id', requireWorkspacePermission('ciIntegrations.write'), async (req: Request, res: Response) => {
  try {
    const deleted = await triggerRuleRepo.deleteById(String(req.params.id), req.workspaceId!)
    if (!deleted) return res.status(404).json({ error: 'trigger rule not found' })
    res.json({ success: true })
  } catch (err) {
    console.error('[trigger-rules] delete failed:', err)
    res.status(500).json({ error: 'failed to delete trigger rule' })
  }
})

export default router
