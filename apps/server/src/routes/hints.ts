/**
 * /api/hints — CRUD for the Hints collection.
 * Thin route layer over hintRepository.
 */
import { Router } from 'express'
import * as hintRepo from '@server/domain/hints/hintRepository.js'
import { deriveHintEfficacy } from '@server/domain/hints/efficacy.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import { Hint } from '@server/db/models/index.js'
import type { HintKind, HintProposalStatus } from '@server/db/models/Hint.js'
import { requireWorkspacePermission } from '@server/infrastructure/auth/middleware.js'
import { computeFingerprint } from '@server/application/analyzer/signalExtraction/index.js'

/** Canonical placeholder used as `errorText` when computing the
 * fingerprint for an OPERATOR-PINNED hint. Operator hints have
 * no observed error yet (the operator is pinning preemptively),
 * so we feed a fixed sentinel to keep the fingerprint
 * deterministic — re-pinning the same scope always produces the
 * same fingerprint. Analyzer-observed signals produce DIFFERENT
 * fingerprints for the same scope (real errorText) — the
 * extractor's overlapping-scope match path bridges the two
 * worlds via the (variantId, entity, state, hintKind) tuple. */
const OPERATOR_PINNED_FINGERPRINT_SENTINEL = '<operator-pinned>'

/** Whitelist of allowed `hintKind` values for operator API input.
 * Belt-and-suspenders: Mongoose enum validation catches bad
 * values at write time too, but rejecting at the route gives a
 * 400 with a clear message instead of a 500 from a downstream
 * ValidationError. */
const VALID_HINT_KINDS: HintKind[] = [
  'state-precondition',
  'fresh-data-needed',
  'pool-exhaustion',
  'pool-quarantine-trend',
  'negative-test-expected-conflict',
  'app-bug-suspected',
]
function isValidHintKind(v: unknown): v is HintKind {
  return typeof v === 'string' && (VALID_HINT_KINDS as string[]).includes(v)
}

const VALID_PROPOSAL_STATUSES: HintProposalStatus[] = [
  'active',
  'proposed',
  'dismissed',
  'stale',
]
function isValidProposalStatus(v: unknown): v is HintProposalStatus {
  return typeof v === 'string' && (VALID_PROPOSAL_STATUSES as string[]).includes(v)
}

/** Normalize an entity/state field from the request body into one
 * of three discriminated states:
 *
 *   - \`{ kind: 'absent' }\`     — field omitted by the caller; do not touch
 *   - \`{ kind: 'clear' }\`      — caller explicitly sent \`null\` (PATCH only)
 *   - \`{ kind: 'value', v }\`   — non-empty string after trim
 *
 * Returns \`{ kind: 'invalid' }\` for type-mismatched or empty-
 * after-trim inputs so the caller can return 400. Untrimmed values
 * once broke fingerprint determinism (\`'cart'\` vs \`'cart '\`)
 * and non-string types flowed through unguarded to the repo. */
function normalizeScopeField(v: unknown): {
  kind: 'absent' | 'clear' | 'invalid'
} | { kind: 'value'; v: string } {
  if (v === undefined) return { kind: 'absent' }
  if (v === null) return { kind: 'clear' }
  if (typeof v !== 'string') return { kind: 'invalid' }
  const trimmed = v.trim()
  if (trimmed.length === 0) return { kind: 'invalid' }
  return { kind: 'value', v: trimmed }
}

const router = Router({ mergeParams: true })

/** Confirm a variantId belongs to the active workspace before passing it
 * down to repo functions that don't carry workspace context. Returns
 * true on match, false otherwise. A value that isn't text is never a
 * match: a JSON body can carry an object, and an object here would be
 * read by the database as a query, matching any variant. */
async function variantBelongsToWorkspace(variantId: unknown, workspaceId: string | undefined): Promise<boolean> {
  if (typeof variantId !== 'string' || !variantId || !workspaceId) return false
  return variantRepo.existsByIdInWorkspace(variantId, workspaceId)
}

// List hints for a variant (active only by default, ?all=true for all)
router.get('/', async (req, res) => {
  try {
    const { variantId, all } = req.query
    if (!variantId) return res.status(400).json({ error: 'variantId required' })
    if (!(await variantBelongsToWorkspace(String(variantId), req.workspaceId))) {
      return res.status(404).json({ error: 'Variant not found in this workspace' })
    }
    const hints = all === 'true'
      ? await hintRepo.findAllForVariant(String(variantId))
      : await hintRepo.findActiveForVariant(String(variantId))
    // Enrich each hint with its derived efficacy — smoothed rate,
    // rated/unrated bucket, adoption rate — so the Agent Memory panel
    // renders the same numbers as the Analytics Hint Efficacy report.
    // Both compute through domain/hints/efficacy.ts.
    res.json(hints.map(h => ({ ...h, ...deriveHintEfficacy(h) })))
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch hints' })
  }
})

// Create a hint (manual seed)
router.post('/', requireWorkspacePermission('hints.write'), async (req, res) => {
  try {
    const {
      variantId,
      category,
      element,
      selector,
      pattern,
      antipattern,
      source,
      // 5F operator-pinned stateful fields.
      entity,
      state,
      hintKind,
      proposalStatus,
    } = req.body
    if (typeof variantId !== 'string' || !variantId || !category) {
      return res.status(400).json({ error: 'variantId and category required' })
    }
    if (!(await variantBelongsToWorkspace(variantId, req.workspaceId))) {
      return res.status(404).json({ error: 'Variant not found in this workspace' })
    }
    // Validate the 5F structured field shape before persistence.
    if (hintKind !== undefined && !isValidHintKind(hintKind)) {
      return res.status(400).json({
        error: `hintKind must be one of: ${VALID_HINT_KINDS.join(', ')}`,
      })
    }
    if (proposalStatus !== undefined && !isValidProposalStatus(proposalStatus)) {
      return res.status(400).json({
        error: `proposalStatus must be one of: ${VALID_PROPOSAL_STATUSES.join(', ')}`,
      })
    }
    // entity + state: trim + type-check via normalizeScopeField.
    // The fields must come together — a half-scoped hint can't
    // carry a deterministic fingerprint and the analyzer's
    // overlap match requires both. POST treats explicit null as
    // "absent" (no field semantically present at create time —
    // a creation has no prior value to clear); only PATCH cares
    // about the clear path.
    const entityNorm = normalizeScopeField(entity)
    const stateNorm = normalizeScopeField(state)
    if (entityNorm.kind === 'invalid' || stateNorm.kind === 'invalid') {
      return res.status(400).json({
        error: 'entity and state, when provided, must be non-empty strings',
      })
    }
    const entityVal = entityNorm.kind === 'value' ? entityNorm.v : undefined
    const stateVal = stateNorm.kind === 'value' ? stateNorm.v : undefined
    if ((entityVal !== undefined) !== (stateVal !== undefined)) {
      return res.status(400).json({
        error: 'entity and state must be supplied together (both or neither)',
      })
    }
    // Stamp a fingerprint at creation when the hint has structured
    // scope — see the OPERATOR_PINNED_FINGERPRINT_SENTINEL note
    // above for the design.
    const fingerprint =
      entityVal && stateVal
        ? computeFingerprint({
            variantId,
            entity: entityVal,
            state: stateVal,
            targetAction: undefined,
            errorText: OPERATOR_PINNED_FINGERPRINT_SENTINEL,
          })
        : undefined
    const id = await hintRepo.insertHint({
      workspaceId: req.workspaceId!,
      variantId,
      source: source || 'custom',
      category,
      element,
      selector,
      pattern,
      antipattern,
      entity: entityVal,
      state: stateVal,
      hintKind,
      proposalStatus,
      fingerprint,
      sourceRunId: 'custom',
      sourceTestName: undefined,
    })
    res.status(201).json({ id })
  } catch (error) {
    res.status(500).json({ error: 'Failed to create hint' })
  }
})

// Update a hint's mutable fields
router.put('/:id', requireWorkspacePermission('hints.write'), async (req, res) => {
  try {
    const exists = await Hint.exists({ _id: req.params.id, workspaceId: req.workspaceId })
    if (!exists) return res.status(404).json({ error: 'Hint not found' })
    const { element, selector, pattern, antipattern } = req.body
    await hintRepo.supersedeHint(req.params.id as string, {
      element,
      selector,
      pattern,
      antipattern,
      lastConfirmedByRunId: 'manual-edit',
    })
    res.json({ success: true })
  } catch (error) {
    res.status(500).json({ error: 'Failed to update hint' })
  }
})

/** Update an existing hint's 5F structured fields.
 *
 * Distinct from PUT /:id (above): PUT changes the ADVICE
 * (selector/pattern/antipattern) and resets confirmation counts —
 * supersede semantics. This endpoint changes only the
 * categorization TAGS (entity, state, hintKind, proposalStatus)
 * and leaves confirmation history intact.
 *
 * Each field is independently optional. Pass `null` to clear a
 * field; omit it to leave it unchanged. Re-pinning structured
 * scope (entity + state) re-stamps the fingerprint. Clearing
 * EITHER half of (entity, state) clears the fingerprint too — a
 * half-scoped hint can't carry a deterministic fingerprint. */
router.patch('/:id/structured-fields', requireWorkspacePermission('hints.write'), async (req, res) => {
  try {
    const exists = await Hint.exists({ _id: req.params.id, workspaceId: req.workspaceId })
    if (!exists) return res.status(404).json({ error: 'Hint not found' })

    const { entity, state, hintKind, proposalStatus } = req.body
    // Validate enums.
    if (hintKind !== undefined && hintKind !== null && !isValidHintKind(hintKind)) {
      return res.status(400).json({
        error: `hintKind must be one of: ${VALID_HINT_KINDS.join(', ')} (or null to clear)`,
      })
    }
    if (proposalStatus !== undefined && proposalStatus !== null && !isValidProposalStatus(proposalStatus)) {
      return res.status(400).json({
        error: `proposalStatus must be one of: ${VALID_PROPOSAL_STATUSES.join(', ')} (or null to clear)`,
      })
    }
    // entity/state: trim + type-check via normalizeScopeField,
    // which also handles the explicit null (clear) path.
    const entityNorm = normalizeScopeField(entity)
    const stateNorm = normalizeScopeField(state)
    if (entityNorm.kind === 'invalid' || stateNorm.kind === 'invalid') {
      return res.status(400).json({
        error: 'entity and state, when provided, must be non-empty strings or null (to clear)',
      })
    }

    // Per-field update plan:
    //   - 'absent' → undefined (do not touch the field)
    //   - 'clear'  → null      (explicit $unset at the repo)
    //   - 'value'  → trimmed string
    const planScopeUpdate = (n: ReturnType<typeof normalizeScopeField>): string | null | undefined => {
      if (n.kind === 'absent') return undefined
      if (n.kind === 'clear') return null
      if (n.kind === 'value') return n.v
      // 'invalid' is already early-returned above; the exhaustive
      // switch makes the discriminator inference cleaner than the
      // ternary chain inline.
      return undefined
    }
    const entityUpdate = planScopeUpdate(entityNorm)
    const stateUpdate = planScopeUpdate(stateNorm)

    const setsEntity = entityUpdate !== undefined
    const setsState = stateUpdate !== undefined

    if (setsEntity || setsState) {
      // Resolve post-update values to compute the new fingerprint.
      // Read current values from Mongo when the request didn't
      // include the field.
      const current = await Hint.findById(req.params.id, { entity: 1, state: 1, variantId: 1 }).lean<{
        entity?: string
        state?: string
        variantId: string
      }>()
      if (!current) return res.status(404).json({ error: 'Hint not found' })
      // Resolve: explicit value (string|null) wins; otherwise
      // inherit current (may be undefined).
      const resolvedEntity =
        setsEntity ? entityUpdate : current.entity ?? null
      const resolvedState =
        setsState ? stateUpdate : current.state ?? null

      // Both halves required for a fingerprint.
      const bothPresent =
        typeof resolvedEntity === 'string' && resolvedEntity.length > 0 &&
        typeof resolvedState === 'string' && resolvedState.length > 0
      const newFingerprint = bothPresent
        ? computeFingerprint({
            variantId: current.variantId,
            entity: resolvedEntity as string,
            state: resolvedState as string,
            targetAction: undefined,
            errorText: OPERATOR_PINNED_FINGERPRINT_SENTINEL,
          })
        : null // explicit clear

      await hintRepo.updateHintStructuredFields(req.params.id as string, {
        entity: entityUpdate,
        state: stateUpdate,
        hintKind: hintKind === undefined ? undefined : hintKind,
        proposalStatus: proposalStatus === undefined ? undefined : proposalStatus,
        fingerprint: newFingerprint,
      })
    } else {
      // No entity/state touched — leave fingerprint alone.
      await hintRepo.updateHintStructuredFields(req.params.id as string, {
        hintKind: hintKind === undefined ? undefined : hintKind,
        proposalStatus: proposalStatus === undefined ? undefined : proposalStatus,
      })
    }
    res.json({ success: true })
  } catch (error) {
    res.status(500).json({ error: 'Failed to update hint structured fields' })
  }
})

// Bulk reactivate all inactive hints for a variant
router.patch('/reactivate-all', requireWorkspacePermission('hints.write'), async (req, res) => {
  try {
    const { variantId } = req.body
    if (typeof variantId !== 'string' || !variantId) return res.status(400).json({ error: 'variantId required' })
    if (!(await variantBelongsToWorkspace(variantId, req.workspaceId))) {
      return res.status(404).json({ error: 'Variant not found in this workspace' })
    }
    // Through the repository, not a query of its own: reactivation has
    // one rule (clear the reason with the flag) and it lives with the
    // single-note path.
    const reactivated = await hintRepo.reactivateAllForVariant(variantId, req.workspaceId!)
    res.json({ success: true, reactivated })
  } catch (error) {
    res.status(500).json({ error: 'Failed to reactivate hints' })
  }
})

// Reactivate a soft-deleted hint
router.patch('/:id/reactivate', requireWorkspacePermission('hints.write'), async (req, res) => {
  try {
    const exists = await Hint.exists({ _id: req.params.id, workspaceId: req.workspaceId })
    if (!exists) return res.status(404).json({ error: 'Hint not found' })
    await hintRepo.reactivateHint(req.params.id as string)
    res.json({ success: true })
  } catch (error) {
    res.status(500).json({ error: 'Failed to reactivate hint' })
  }
})

// Bulk hard-delete: every hint for a variant, active and inactive.
// Powers the "Delete Agent Memory" affordance on the Hints page —
// same shape as the bulk test-case delete (routes/testCases.ts).
router.delete('/', requireWorkspacePermission('hints.write'), async (req, res) => {
  try {
    const { variantId } = req.query
    if (!variantId) return res.status(400).json({ error: 'variantId required' })
    if (!(await variantBelongsToWorkspace(String(variantId), req.workspaceId))) {
      return res.status(404).json({ error: 'Variant not found in this workspace' })
    }
    const deleted = await hintRepo.deleteAllForVariant(String(variantId), req.workspaceId!)
    res.json({ success: true, deleted })
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete hints' })
  }
})

// Deactivate (soft-delete)
router.delete('/:id', requireWorkspacePermission('hints.write'), async (req, res) => {
  try {
    const exists = await Hint.exists({ _id: req.params.id, workspaceId: req.workspaceId })
    if (!exists) return res.status(404).json({ error: 'Hint not found' })
    // Names the person, because "turned off by hand" and "evicted by the
    // cap" want different responses from whoever reads it later.
    await hintRepo.deactivateHint(
      req.params.id as string,
      `Turned off from the Agent Memory screen by ${req.user?.email ?? req.user?.id ?? 'a user'}.`,
    )
    res.json({ success: true })
  } catch (error) {
    res.status(500).json({ error: 'Failed to deactivate hint' })
  }
})

// Hard delete
router.delete('/:id/permanent', requireWorkspacePermission('hints.write'), async (req, res) => {
  try {
    await Hint.findOneAndDelete({ _id: req.params.id, workspaceId: req.workspaceId })
    res.json({ success: true })
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete hint' })
  }
})

export default router
