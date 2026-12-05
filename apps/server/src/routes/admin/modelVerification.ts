/**
 * /api/admin/model-verification — superadmin-only model-health surface.
 *
 * Two endpoints:
 *   - `GET  /` — list every target's current resolved config + the
 *     most recent persisted verification status. The catalog page on
 *     the admin frontend renders one row per entry.
 *   - `POST /:targetId/verify` — per-row "Check now". Runs the same
 *     `verifyModel` function the scheduled sweep uses, persists the
 *     result, and returns the freshly-written row.
 *   - `POST /check` — checks a model for an agent BEFORE it is saved:
 *     the Assignments page's per-agent Save asks this first and
 *     saves only on `works` or `unreachable`. Same probe, records nothing.
 *
 * The "Check all now" banner button on the catalog does NOT mount
 * here — it hits `POST /api/admin/scheduled-jobs/verifyAllModels/run-now`
 * directly, so there is exactly one run-all path the admin UI invokes.
 *
 * Sits behind `requireSession` + `requireSuperadmin` — the
 * `routes/admin/` trust-boundary rule. The per-row check writes a row
 * to the ModelVerificationStatus collection; we don't write a
 * dedicated audit row for it (the catalog row itself is the
 * operator-visible record, and operators check rows often enough that
 * an audit per check would clutter the log without adding signal).
 * The scheduled-job "Check all now" path already audits through
 * `requireSuperadmin`'s run-now audit action.
 */
import { Router } from 'express'
import {
  requireSession,
  requireSuperadmin,
} from '@server/infrastructure/auth/middleware.js'
import {
  listVerificationTargets,
  findVerificationTarget,
  candidateAgentTarget,
  checkCandidateModel,
  listAllStatuses,
  findStatusByTargetId,
  markChecking,
  verifyModel,
  type VerificationTarget,
} from '@server/application/modelVerification/index.js'
import { ADMIN_AGENT_NAMES, type AdminAgentName } from '@server/db/models/AppSettings.js'
import type {
  IModelVerificationStatus,
  ModelVerificationState,
  ModelVerificationErrorClass,
  ModelVerificationTargetKind,
} from '@server/db/models/ModelVerificationStatus.js'

const router = Router()

router.use(requireSession, requireSuperadmin)

// ── Wire shapes ─────────────────────────────────────────────────────

/** One row in the GET / payload. Combines the live-resolved target
 * config with the persisted verification status (or `null` when the
 * row has never been checked). */
export interface ModelTargetRow {
  targetId: string
  targetKind: ModelVerificationTargetKind
  displayName: string
  provider: string
  model: string
  modelSpec: string
  apiKeyEnvChain: readonly string[]
  /** Masked preview of the resolved API key (first/last few chars), or
   * `null` when no key in the chain is set. The full secret never
   * leaves the server — only this preview. */
  apiKeyPreview: string | null
  /** The env var the preview was read from (first set entry in the
   * chain), or `null`. Shown next to the preview so a fallback var
   * isn't misattributed during a rotation. */
  apiKeyEnvUsed: string | null
  baseUrlEnvChain: readonly string[]
  modelEnvChain: readonly string[]
  /** Embedding-only. The current configured vector length. */
  expectedDimensions?: number
  /** Embedding-only. True when the local bundled model serves this: it needs
   * no key (the call uses a placeholder), so the UI shows "served locally" and
   * a missing key does not downgrade the row. */
  servedLocally?: boolean
  /** The persisted status. `null` when no check has ever run for this
   * target — the UI renders "Not checked yet" in that case. */
  status: ModelVerificationStatusRow | null
}

export interface ModelVerificationStatusRow {
  state: ModelVerificationState
  errorClass: ModelVerificationErrorClass | null
  errorMessage: string | null
  fixMessage: string | null
  latencyMs: number | null
  observedDimensions: number | null
  lastCheckedAt: string | null
  lastSuccessAt: string | null
  /** Provider + model the cached state was recorded against.
   * Exposed so the frontend can detect a stale-Verified pill: when the
   * operator has changed the target's resolved model since the check
   * ran, these fields no longer match the target's current `provider`
   * + `model` and the pill must downgrade to "Not checked yet" until a
   * fresh Check now runs. `provider` may be null on cached rows whose
   * provider was undefined at check time. */
  checkedProvider: string | null
  checkedModelId: string | null
}

function projectStatus(
  row: IModelVerificationStatus | null,
): ModelVerificationStatusRow | null {
  if (!row) return null
  return {
    state: row.state,
    errorClass: row.errorClass ?? null,
    errorMessage: row.errorMessage ?? null,
    fixMessage: row.fixMessage ?? null,
    latencyMs: row.latencyMs ?? null,
    observedDimensions: row.observedDimensions ?? null,
    lastCheckedAt: row.lastCheckedAt ? row.lastCheckedAt.toISOString() : null,
    lastSuccessAt: row.lastSuccessAt ? row.lastSuccessAt.toISOString() : null,
    checkedProvider: row.provider ?? null,
    checkedModelId: row.modelId,
  }
}

function projectTarget(
  target: VerificationTarget,
  status: IModelVerificationStatus | null,
): ModelTargetRow {
  const base: ModelTargetRow = {
    targetId: target.targetId,
    targetKind: target.kind === 'embedding' ? 'embedding' : 'agent',
    displayName: target.displayName,
    provider: target.provider,
    model: target.model,
    modelSpec: target.modelSpec,
    apiKeyEnvChain: target.apiKeyEnvChain,
    apiKeyPreview: target.apiKeyPreview,
    apiKeyEnvUsed: target.apiKeyEnvUsed,
    baseUrlEnvChain: target.baseUrlEnvChain,
    modelEnvChain: target.modelEnvChain,
    status: projectStatus(status),
  }
  if (target.kind === 'embedding') {
    base.expectedDimensions = target.expectedDimensions
    base.servedLocally = target.servedLocally
  }
  return base
}

/** The server half of the fix-note rule — mirrors the frontend
 * `effectiveModelState` helper (pages/Admin/Agents/Models). A row counts toward
 * the shared `anyNotWorking` signal only when it will ACTUALLY show a fix note:
 * a live API key is set, the checked model/provider still match the current
 * assignment, the state is `notWorking`, and a fix message is present. A row
 * downgraded by a missing key or a since-changed model must NOT light the
 * indicators, exactly as the Assignments page suppresses its per-row note.
 * (This snapshot has no in-flight `checking` state — that is client-only and
 * only refines the on-page banner.) Keep in sync with the frontend helper. */
function rowEffectivelyNotWorking(r: ModelTargetRow): boolean {
  const s = r.status
  if (!s || s.state !== 'notWorking' || !s.fixMessage) return false
  // A served-locally row needs no key, so a null preview does not mean
  // "unconfigured" for it — a genuinely failing local model still counts.
  if (r.apiKeyPreview === null && !r.servedLocally) return false
  const modelChanged =
    s.checkedModelId !== r.model || (s.checkedProvider ?? null) !== (r.provider ?? null)
  return !modelChanged
}

// ── GET / ───────────────────────────────────────────────────────────

router.get('/', async (_req, res) => {
  try {
    const targets = listVerificationTargets()
    const statuses = await listAllStatuses()
    const byTarget = new Map(statuses.map((s) => [s.targetId, s]))
    const rows = targets.map((t) => projectTarget(t, byTarget.get(t.targetId) ?? null))
    // Aggregate signal read by the sub-nav red-dot and the Global Admin
    // discovery dot. Uses the effective predicate (not raw saved state) so a
    // row with a missing key or a since-changed model does not light a dot that
    // points at a page showing no fix note.
    const anyNotWorking = rows.some(rowEffectivelyNotWorking)
    res.json({ targets: rows, anyNotWorking })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to list model targets',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// ── POST /check ─────────────────────────────────────────────────────

/** Checks a model for an agent before it is saved. Body:
 * `{ agent, model }`, where `model` is a `supplier:model` spec, or `null`
 * for the default the agent would fall back to without a model of its own.
 * Answers `{ outcome: 'works' | 'unreachable' | 'fails', model, ... }`,
 * `model` being the spec actually checked. Records nothing: the model is
 * not the agent's until the page saves it. */
router.post('/check', async (req, res) => {
  const body = (req.body ?? {}) as { agent?: unknown; model?: unknown }
  const agent = body.agent
  if (typeof agent !== 'string' || !(ADMIN_AGENT_NAMES as readonly string[]).includes(agent)) {
    return res.status(400).json({ error: 'Unknown agent' })
  }
  const model = body.model
  if (model !== null && (typeof model !== 'string' || model.trim() === '')) {
    return res.status(400).json({ error: 'model must be a model name, or null for the default' })
  }
  try {
    const target = candidateAgentTarget(agent as AdminAgentName, model === null ? null : model.trim())
    const result = await checkCandidateModel(target)
    return res.json({ ...result, model: target.modelSpec })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to check model',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// ── POST /:targetId/verify ──────────────────────────────────────────

router.post('/:targetId/verify', async (req, res) => {
  const targetId = req.params.targetId
  try {
    const target = findVerificationTarget(targetId)
    if (!target) {
      return res.status(404).json({
        error: `No model target with id "${targetId}"`,
      })
    }

    // Optimistic "checking" state so the caller's UI can flip the pill
    // while the provider call is in flight (if the caller polls between
    // the POST and its own response, they see "Checking…"). The verifier
    // overwrites the row when it completes.
    await markChecking(
      target.targetId,
      target.displayName,
      target.kind === 'embedding' ? 'embedding' : 'agent',
      target.model, // VerificationTarget.model — the public-facing model id, persisted as modelId
    )

    await verifyModel(target)
    const status = await findStatusByTargetId(target.targetId)
    return res.json({
      target: projectTarget(target, status),
    })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to verify model',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

export default router
