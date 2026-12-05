/**
 * /api/admin/pricing — superadmin-only model-pricing surface.
 *
 * Five endpoints, and none of them sets a price:
 *
 *   - `GET  /api/admin/pricing` — returns every row in `modelPricing`
 *     sorted by `namePattern` (then `provider` as a stable tiebreaker
 *     for two rows that share a pattern). The full row is exposed
 *     including the provenance fields (`_unpriced`, `_source`,
 *     `discoveredAt`, `discoveredSource`) so the admin UI can badge
 *     each row.
 *
 *   - `GET  /api/admin/pricing/coverage` — how much of the catalog is
 *     priced.
 *
 *   - `POST /api/admin/pricing/:id/approve-swing` and
 *     `.../reject-swing` — accept or discard a rate change upstream
 *     proposed that tripped the swing guard. A judgment about
 *     upstream's own number, not a number of ours: rejecting clears the
 *     pending fields and leaves the row under upstream's control, so
 *     the same swing may be proposed again on the next refresh.
 *
 *   - `PUT  /api/admin/pricing/:id/capability` — correct what a model
 *     can DO, rather than what it costs. Body is
 *     `{ capability: 'toolCalling' | 'imageInput', value: boolean | null }`;
 *     `null` clears the correction and returns the row to whatever upstream
 *     reports. It writes the single `<capability>Override` field and touches
 *     no provenance flag, so the row keeps refreshing afterwards.
 *
 *     `imageInput` is here because the removed price edit carried the
 *     vision flag as a passenger, so without this there would be no way left
 *     to correct a model the catalog describes wrongly.
 *
 * **There is no route that sets a price.** There used to be a
 * `PUT /api/admin/pricing/:id` that wrote rates by hand and pinned the
 * row so no refresh would ever correct it. Four rows sat that way for
 * three months, hand-typed, unreviewable, and invisible to every
 * mechanism that would otherwise have caught a stale rate. A price now
 * comes from upstream or the row shows as unpriced; there is no third
 * option, and nothing to reintroduce one.
 *
 * Every endpoint sits behind `requireSession` + `requireSuperadmin`,
 * which together enforce: signed-in caller + `isSuperadmin: true` +
 * `x-superadmin-mode: on` header. The middleware combination is the
 * actual data-protection boundary; the frontend's RequireSuperadmin
 * route wrapper is UX defense-in-depth.
 *
 * Identity fields (`namePattern`, `provider`) are on no surface here.
 * Changing identity on an existing row would conflict with the unique
 * `(namePattern, provider)` index and confuse provenance. Someone who needs
 * a new identity deletes and inserts via mongosh.
 */
import { Router } from 'express'
import {
  requireSession,
  requireSuperadmin,
} from '@server/infrastructure/auth/middleware.js'
import {
  getMetricsRepository,
  type OverridableCapability,
} from '@server/infrastructure/bi/index.js'
import { getPricingCoverage } from '@server/application/bi/pricingCoverage.js'
import { isOriginPolicyActive } from '@server/infrastructure/bi/originPolicyConfig.js'
import {
  invalidateModelCapabilitiesCache,
  effectiveCapabilities,
  liveRowsByModelKey,
  siblingsOf,
} from '@server/application/agents/getModelCapabilities.js'
import type { IModelPricing } from '@server/db/biModels/ModelPricing.js'
import { deriveFrontierSet, collectionsForRow } from '@server/infrastructure/bi/curatedModels.js'
import { deriveCostCategories } from '@server/infrastructure/bi/costCategory.js'
import { originOf } from '@server/infrastructure/bi/modelVendorOrigin.js'
import { modelAvailability, supplierStatuses } from '@server/application/modelVerification/index.js'
import { listingJobIdFor } from '@server/application/scheduling/modelPricingRefresh.js'
import {
  auditedAction,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'

const router = Router()

router.use(requireSession, requireSuperadmin)

/**
 * Everything the client needs that is NOT stored on the row.
 *
 * Three response paths (the list GET, the rate PUT, the capability PUT) all
 * hand back a row and all three must agree — the client swaps the returned row
 * straight into its list, so a field one path adds and another omits shows up
 * as a badge that vanishes when you edit an unrelated number.
 *
 * Two kinds of derivation live here:
 *
 *   - **Overlays**: `collections` and `costCategory`, computed across
 *     ALL rows because Frontier needs a per-provider price band and cost
 *     category needs the whole ranking to place each model.
 *   - **Effective capabilities**: the row's override, then its own
 *     value, then what its siblings at other suppliers agree on, via
 *     `effectiveCapabilities`, the one rule `getModelCapabilities` also uses. Computed server-side rather
 *     than left to the client so the picker's chip, its badges, its save-time
 *     warning and the runtime gate cannot drift apart — they are the same
 *     number from the same function. Undefined stays undefined: unknown is a
 *     real state and must not collapse into "unsupported".
 */
function decorateRow(
  row: IModelPricing,
  frontierSet: ReadonlySet<string>,
  costCategories: ReadonlyMap<string, string>,
  byKey: ReadonlyMap<string, readonly IModelPricing[]>,
) {
  const effective = effectiveCapabilities(row, siblingsOf(row, byKey))
  return {
    ...row,
    collections: collectionsForRow(row.namePattern, frontierSet),
    costCategory: costCategories.get(row.namePattern),
    // Who built the model and where they are based, derived from the
    // name pattern. A third overlay alongside `collections` and `costCategory`:
    // computed on read, never stored, no schema change.
    origin: originOf(row.namePattern),
    toolCalling: effective.toolCalling,
    // Same treatment for vision, which also has an override. The client
    // reads one field and never has to know a correction was involved.
    imageInput: effective.imageInput,
    // Filled from siblings like the two above. Written over the row's own
    // fields because the screens already read these names.
    reasoning: effective.reasoning,
    maxInputTokens: effective.maxInputTokens,
    // No operator override exists for this one — reasoning is
    // advisory, never a gate, so there is nothing to correct. Surfaced under
    // the effective name anyway so the client reads one consistent shape and
    // does not have to know which capabilities happen to be overridable today.
    reasoningEffortReducible: row.reasoningEffortReducibleUpstream,
  }
}

// ── GET /coverage ──────────────────────────────────────────────────────
//
// Distinct models that appear in `runMetrics.byModel`, joined against
// `bi.modelPricing`. Drives the admin Pricing-page coverage banner
// (headline count of unpriced-in-use models) and the "in use only"
// filter on the rate-card table. See `application/bi/pricingCoverage.ts`
// for the aggregation + join semantics.
router.get('/coverage', async (_req, res) => {
  try {
    const coverage = await getPricingCoverage()
    res.json(coverage)
  } catch (err) {
    res.status(500).json({
      error: 'Failed to compute pricing coverage',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// ── GET ────────────────────────────────────────────────────────────────

router.get('/', async (_req, res) => {
  try {
    // LIVE rows only. A model OpenRouter no longer lists, or can no
    // longer quote a price for, is not something an operator should be able to
    // pick. Every other consumer of pricing — cost, billing, capability —
    // deliberately keeps using `listModelPricing()`, because a run that used a
    // since-retired model still needs its price to compute what it cost.
    const repo = getMetricsRepository()
    // Live rows for the table; retired ones as identity + reason only, so the
    // assignment screens can explain a model an agent is still pointed at
    // without it reappearing as something pickable.
    const [rows, retired] = await Promise.all([
      repo.listLiveModelPricing(),
      repo.listRetiredModelPricing(),
    ])
    // Overlay the picker's facet collections onto each row. Otto
    // Curated is a static code-owned membership; Frontier is DERIVED from the
    // rows' own metadata (reasoning + vision + current-gen context + top price
    // band per provider — see `deriveFrontierSet`). Frontier is computed once
    // over all rows because it needs the per-provider price band. Neither is
    // stored on the doc: no schema change for the overlay, no migration.
    const frontierSet = deriveFrontierSet(rows)
    // Cost category (Low/Medium/High/Premium) by rank
    // percentile over the priced models: thirds, then the priciest tenth for
    // Premium. Another server-side overlay, like `collections`.
    const costCategories = deriveCostCategories(rows)
    // Whether this install can pick each model: the same rule the save check
    // and the run check use, so the picker never offers one they refuse.
    // Siblings come from these same live rows, the rule `effectiveCapabilities`
    // asks for, so a retired row's stale value never fills a live one.
    const byKey = liveRowsByModelKey(rows)
    const decorated = rows.map((r) => {
      const availability = modelAvailability(r.namePattern)
      return {
        ...decorateRow(r, frontierSet, costCategories, byKey),
        available: availability.available,
        ...(availability.available ? {} : { unavailableReason: availability.reason }),
      }
    })
    // Sort by namePattern ascending, then provider (null-last) as a
    // stable tiebreaker for two rows sharing a pattern (e.g. the
    // `claude-haiku-4-5` row priced once for `anthropic` and once
    // for `openrouter`). Done server-side so the client doesn't
    // re-sort and provenance badges stay aligned with the table
    // order in screenshots.
    const sorted = [...decorated].sort((a, b) => {
      const np = a.namePattern.localeCompare(b.namePattern)
      if (np !== 0) return np
      const ap = a.provider ?? '￿'
      const bp = b.provider ?? '￿'
      return ap.localeCompare(bp)
    })
    // The page cannot work this out for itself: the policy is
    // server-side deploy config, and the frontend country set mirrors the
    // taxonomy, not whether the switch is on.
    const suppliers = supplierStatuses().map((s) => ({
      ...s,
      ...(listingJobIdFor(s.supplier) ? { listingJobId: listingJobIdFor(s.supplier) } : {}),
    }))
    res.json({ rows: sorted, retired, originPolicyActive: isOriginPolicyActive(), suppliers })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to read model pricing',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// ── PUT ────────────────────────────────────────────────────────────────



// ── Pending-swing review ───────────────────────────────────────────────
//
// The refresh stashes a proposed rate that swings more than 10x from the
// current row into the `pending*` fields rather than overwriting the live
// rates. These two endpoints let an admin approve or reject each one.
// Approve writes the pending values to the live fields; reject clears the
// pending fields and leaves the live rates alone. Both are wrapped in
// `auditedAction` against `pricing.updated` so the whole history of price
// changes lives behind one audit-log filter.
//
// Neither types a number, which is why both survived the removal of the
// hand price edit. Rejecting is
// temporary by design: nothing pins a row any more, so the next refresh is
// free to propose the same change again. The screen says so, because
// discovering it from a re-proposed rate a day later is worse.

router.post('/:id/approve-swing', async (req, res) => {
  const id = req.params.id
  if (!id) return res.status(400).json({ error: 'id required' })
  try {
    const updated = await auditedAction(
      {
        action: AUDIT_ACTIONS.pricing.updated,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.model_pricing,
        targetId: id,
        meta: { kind: 'approve-pending-swing', via: req.originalUrl },
      },
      async () => {
        const row = await getMetricsRepository().approveModelPricingPendingSwing(id)
        if (!row) {
          const err = new Error(`No pending swing on modelPricing row _id=${id}`)
          ;(err as Error & { _httpStatus?: number })._httpStatus = 404
          throw err
        }
        return row
      },
      (row) => ({
        namePattern: row.namePattern,
        provider: row.provider,
        inputCentsPer1M: row.inputCentsPer1M,
        outputCentsPer1M: row.outputCentsPer1M,
      }),
    )
    res.json({ row: updated })
  } catch (err) {
    const status = (err as Error & { _httpStatus?: number })?._httpStatus ?? 500
    res.status(status).json({
      error: status === 404 ? 'No pending price change on that row' : 'Failed to approve pending swing',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

router.post('/:id/reject-swing', async (req, res) => {
  const id = req.params.id
  if (!id) return res.status(400).json({ error: 'id required' })
  try {
    const updated = await auditedAction(
      {
        action: AUDIT_ACTIONS.pricing.updated,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.model_pricing,
        targetId: id,
        meta: { kind: 'reject-pending-swing', via: req.originalUrl },
      },
      async () => {
        const row = await getMetricsRepository().rejectModelPricingPendingSwing(id)
        if (!row) {
          const err = new Error(`No modelPricing row with _id=${id}`)
          ;(err as Error & { _httpStatus?: number })._httpStatus = 404
          throw err
        }
        return row
      },
      (row) => ({ namePattern: row.namePattern, provider: row.provider }),
    )
    res.json({ row: updated })
  } catch (err) {
    const status = (err as Error & { _httpStatus?: number })?._httpStatus ?? 500
    res.status(status).json({
      error: status === 404 ? 'Model pricing row not found' : 'Failed to reject pending swing',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/**
 * PUT /api/admin/pricing/:id/capability — operator correction of a model
 * capability.
 *
 * Reached from the model picker when an operator saves a model the catalog
 * reports as unable to do what the agent needs. The warning there is advisory
 * — capability data can be missing or stale — so saving through it has to
 * RECORD the operator's assertion, or the runtime gate would refuse
 * the very model they just insisted on. This endpoint is that record.
 *
 * Writes exactly one field via `setModelPricingCapabilityOverride`, which by
 * construction cannot change the row's `_source`. See the
 * file header for why that separation is load-bearing.
 */
/** The capabilities this route accepts, in the order the error message
 * lists them. Kept beside the route rather than imported as a value so the
 * check and the message can never disagree. */
const OVERRIDABLE_CAPABILITIES: readonly OverridableCapability[] = ['toolCalling', 'imageInput']

router.put('/:id/capability', async (req, res) => {
  const id = req.params.id
  if (!id) return res.status(400).json({ error: 'id required' })

  const body = (req.body ?? {}) as Record<string, unknown>
  // An allowlist rather than a free-form field name: this value feeds a
  // `$set` path, and the repo method's narrow type is the second seam that
  // stops an arbitrary key reaching Mongo.
  //
  // Tool calling is here because the runtime gate checks runs for it. Vision
  // arrived when the price edit that used to carry it was removed: without
  // this there would be no way left to correct a model the catalog
  // describes wrongly.
  const capability = body.capability
  if (!OVERRIDABLE_CAPABILITIES.includes(capability as OverridableCapability)) {
    return res.status(400).json({
      error: `capability must be one of: ${OVERRIDABLE_CAPABILITIES.join(', ')}`,
    })
  }
  const value = body.value
  // `null` is meaningful — it CLEARS the correction and hands the row back to
  // upstream — so it is accepted where `undefined` is not.
  if (value !== null && typeof value !== 'boolean') {
    return res.status(400).json({ error: 'value must be a boolean or null' })
  }

  try {
    const updated = await auditedAction(
      {
        action: AUDIT_ACTIONS.pricing.capability_overridden,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.model_pricing,
        targetId: id,
        meta: { capability, value, via: req.originalUrl },
      },
      async () => {
        const row = await getMetricsRepository().setModelPricingCapabilityOverride(
          id,
          capability as OverridableCapability,
          value,
        )
        if (!row) {
          const err = new Error(`No modelPricing row with _id=${id}`)
          ;(err as Error & { _httpStatus?: number })._httpStatus = 404
          throw err
        }
        return row
      },
      (row) => ({
        namePattern: row.namePattern,
        provider: row.provider,
        toolCallingOverride: row.toolCallingOverride,
        toolCallingUpstream: row.toolCallingUpstream,
        imageInputOverride: row.imageInputOverride,
        imageInput: row.imageInput,
        // Recorded so the audit trail proves the row stayed syncable — the
        // whole reason this is not the rate PUT.
        _source: row._source,
      }),
    )

    // The gate reads through the cached capability resolve, so without this the
    // operator's correction would not take effect until the TTL expired — and
    // the run they were about to start is the one that needs it.
    invalidateModelCapabilitiesCache()

    const all = await getMetricsRepository().listModelPricing()
    const frontierSet = deriveFrontierSet(all)
    const costCategories = deriveCostCategories(all)
    res.json({ row: decorateRow(updated, frontierSet, costCategories, liveRowsByModelKey(all)) })
  } catch (err) {
    const status = (err as Error & { _httpStatus?: number })?._httpStatus ?? 500
    res.status(status).json({
      error: status === 404 ? 'Model pricing row not found' : 'Failed to update model capability',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

export default router
